// WeCom (企业微信) self-built app: authorize URLs and code → member resolution.
// Endpoints per WeCom developer docs: gettoken, auth/getuserinfo, user/get, department/get.
// The same code talks to the real WeCom or to e2e/fake-wecom (set WECOM_*_BASE).
import type { Config } from './config.ts'

export interface WecomMember { userid: string; name: string; department: string; email?: string }

export class WecomError extends Error {
  errcode: number
  constructor(errcode: number, message: string) { super(message); this.errcode = errcode }
}

export class Wecom {
  private cfg: NonNullable<Config['wecom']>
  private token?: { value: string; exp: number }
  constructor(cfg: NonNullable<Config['wecom']>) { this.cfg = cfg }

  /** In-WeCom web OAuth (mode web) or external-browser QR login (mode qr). */
  authorizeUrl(mode: 'web' | 'qr', redirectUri: string, state: string): string {
    if (mode === 'qr') {
      const u = new URL('/wwlogin/sso/login', this.cfg.loginBase)
      u.search = new URLSearchParams({ login_type: 'CorpApp', appid: this.cfg.corpId, agentid: this.cfg.agentId, redirect_uri: redirectUri, state }).toString()
      return u.toString()
    }
    const u = new URL('/connect/oauth2/authorize', this.cfg.openBase)
    u.search = new URLSearchParams({ appid: this.cfg.corpId, redirect_uri: redirectUri, response_type: 'code', scope: 'snsapi_base', state, agentid: this.cfg.agentId }).toString()
    return `${u.toString()}#wechat_redirect`
  }

  private async call(path: string, params: Record<string, string>): Promise<any> {
    const u = new URL(path, this.cfg.apiBase)
    u.search = new URLSearchParams(params).toString()
    const r = await fetch(u, { signal: AbortSignal.timeout(10_000) })
    if (!r.ok) throw new WecomError(-1, `WeCom ${path} HTTP ${r.status}`)
    const body = await r.json() as any
    if (body.errcode) throw new WecomError(body.errcode, `WeCom ${path}: ${body.errcode} ${body.errmsg ?? ''}`)
    return body
  }

  private async accessToken(): Promise<string> {
    if (this.token && this.token.exp > Date.now()) return this.token.value
    const body = await this.call('/cgi-bin/gettoken', { corpid: this.cfg.corpId, corpsecret: this.cfg.secret })
    // Refresh five minutes before WeCom's expiry (normally 7200 s).
    this.token = { value: body.access_token, exp: Date.now() + Math.max(60, (body.expires_in ?? 7200) - 300) * 1000 }
    return this.token.value
  }

  private async withToken<T>(fn: (token: string) => Promise<T>): Promise<T> {
    try { return await fn(await this.accessToken()) }
    catch (err) {
      // 40014 invalid / 42001 expired access_token: fetch a new one once.
      if (err instanceof WecomError && (err.errcode === 40014 || err.errcode === 42001)) { this.token = undefined; return fn(await this.accessToken()) }
      throw err
    }
  }

  /** Resolves a single-use login code (valid 5 min) to an active organization member. Non-members (openid only) and inactive members are rejected. */
  async memberFromCode(code: string): Promise<WecomMember> {
    const info = await this.withToken(t => this.call('/cgi-bin/auth/getuserinfo', { access_token: t, code }))
    if (!info.userid) throw new WecomError(60011, 'login is not an organization member')
    const user = await this.withToken(t => this.call('/cgi-bin/user/get', { access_token: t, userid: info.userid }))
    // WeCom user/get status: 1 = active, 2 = disabled, 4 = inactive, 5 = departed.
    if (typeof user.status === 'number' && user.status !== 1) throw new WecomError(60011, 'WeCom member is not active')
    const dept = Array.isArray(user.department) && user.department.length ? String(user.main_department ?? user.department[0]) : ''
    const email = typeof user.biz_mail === 'string' && user.biz_mail ? user.biz_mail : (typeof user.email === 'string' ? user.email : '')
    return { userid: info.userid, name: user.name || info.userid, department: dept, ...(email ? { email } : {}) }
  }
}
