import http, { type IncomingMessage, type ServerResponse } from 'node:http'
import https from 'node:https'
import { createHmac, timingSafeEqual } from 'node:crypto'
import { brotliDecompressSync, gunzipSync, inflateSync } from 'node:zlib'
import type { PreviewGatewayConfig } from './config.ts'
import { PreviewRuntimeManager, type PreviewTargetSpec } from './runtime.ts'

const PREVIEW_COOKIE = 'preview_target'
const BOARD_COOKIE = 'cloister_board'
const SUBDOMAIN_AUTH_COOKIE = 'cloister_preview_auth'
const GATEWAY_COOKIES = new Set([PREVIEW_COOKIE, BOARD_COOKIE, SUBDOMAIN_AUTH_COOKIE])

interface AuthResult {
  allowed: true
  kind: 'default' | 'pr' | 'session'
  member: string
  display_name?: string
  target_id: string
  label: string
  project_id?: string
  issue_id?: string
  delivery_id?: string
  repo?: string
  pr?: number
  sha?: string
  task_id?: string
  orchestrator_url?: string
}

function safeDecode(v: string) {
  try {
    return decodeURIComponent(v)
  } catch {
    return v
  }
}

function parseCookies(header: string | undefined): Record<string, string> {
  const out: Record<string, string> = {}
  if (!header) return out
  for (const part of header.split(';')) {
    const idx = part.indexOf('=')
    if (idx <= 0) continue
    const k = part.slice(0, idx).trim()
    const v = part.slice(idx + 1).trim()
    if (!k) continue
    // Only decode gateway-owned cookies; preserve arbitrary application cookie values as-is.
    out[k] = GATEWAY_COOKIES.has(k) ? safeDecode(v) : v
  }
  return out
}

function stripGatewayCookies(header: string | undefined): string | undefined {
  if (!header) return undefined
  const kept: string[] = []
  for (const part of header.split(';')) {
    const trimmed = part.trim()
    if (!trimmed) continue
    const idx = trimmed.indexOf('=')
    const name = idx > 0 ? trimmed.slice(0, idx).trim() : trimmed
    if (GATEWAY_COOKIES.has(name)) continue
    kept.push(trimmed)
  }
  return kept.length > 0 ? kept.join('; ') : undefined
}

function cookieNameFromSetCookie(line: string) {
  const idx = line.indexOf('=')
  return idx > 0 ? line.slice(0, idx).trim().toLowerCase() : ''
}

function safeNext(raw: string | null | undefined, fallback = '/') {
  if (!raw || !raw.startsWith('/') || raw.startsWith('//') || /[\r\n\\]/.test(raw)) return fallback
  return raw
}

function readBody(req: IncomingMessage, maxBytes = 8 * 1024 * 1024): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = []
    let total = 0
    req.on('data', (chunk: Buffer) => {
      total += chunk.length
      if (total > maxBytes) {
        reject(new Error('request body too large'))
        req.destroy()
        return
      }
      chunks.push(chunk)
    })
    req.on('end', () => resolve(Buffer.concat(chunks)))
    req.on('error', reject)
  })
}

function writeJson(res: ServerResponse, status: number, body: unknown) {
  const raw = JSON.stringify(body)
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'content-length': Buffer.byteLength(raw) })
  res.end(raw)
}

function cookieAttr(secure: boolean) {
  return secure ? '; Secure' : ''
}

function clearCookieLines(names: string[], secure: boolean, excludeLower = new Set<string>()) {
  return names
    .filter((name) => !excludeLower.has(name.toLowerCase()))
    .map((name) => `${name}=; Path=/; Max-Age=0; HttpOnly; SameSite=Lax${cookieAttr(secure)}`)
}

function signToken(secret: string, payload: object): string {
  const body = Buffer.from(JSON.stringify(payload), 'utf8').toString('base64url')
  const sig = createHmac('sha256', secret).update(body).digest('base64url')
  return `${body}.${sig}`
}

function verifyToken<T>(secret: string, token: string | undefined): T | null {
  if (!token) return null
  const dot = token.indexOf('.')
  if (dot <= 0) return null
  const body = token.slice(0, dot)
  const sig = token.slice(dot + 1)
  const expected = createHmac('sha256', secret).update(body).digest('base64url')
  const a = Buffer.from(sig)
  const b = Buffer.from(expected)
  if (a.length !== b.length || !timingSafeEqual(a, b)) return null
  try {
    const parsed = JSON.parse(Buffer.from(body, 'base64url').toString('utf8')) as T & { exp?: number }
    if (typeof parsed.exp === 'number' && parsed.exp < Date.now()) return null
    return parsed
  } catch {
    return null
  }
}

function renderBanner(label: string, hasAuthHook: boolean) {
  const safeLabel = label.replace(/[<>&"']/g, (ch) => ({ '<': '&lt;', '>': '&gt;', '&': '&amp;', '"': '&quot;', "'": '&#39;' }[ch] ?? ch))
  const roleControl = hasAuthHook
    ? `<select id="__pv_role" style="margin-left:8px;font-size:12px;padding:2px 6px;border-radius:4px;border:1px solid #475569;background:#1e293b;color:#f8fafc"><option value="">切换角色…</option></select>` +
      `<script>(function(){var s=document.getElementById('__pv_role');if(!s)return;fetch('/__preview/roles',{credentials:'same-origin'}).then(function(r){return r.ok?r.json():null}).then(function(d){if(!d||!d.roles)return;d.roles.forEach(function(item){var o=document.createElement('option');o.value=item.id;o.textContent=item.label;s.appendChild(o);});});s.onchange=function(){if(!s.value)return;fetch('/__preview/switch-role',{method:'POST',credentials:'same-origin',headers:{'content-type':'application/json'},body:JSON.stringify({role:s.value})}).then(function(r){if(r.ok)location.reload();});};})();</script>`
    : ''
  return (
    `<div id="__precinct_preview_banner" style="position:fixed;right:14px;bottom:14px;z-index:2147483647;display:flex;align-items:center;gap:8px;padding:7px 12px;border-radius:999px;background:rgba(15,23,42,0.92);color:#f8fafc;font:12px/1.2 -apple-system,BlinkMacSystemFont,sans-serif;box-shadow:0 6px 20px rgba(0,0,0,0.28)">` +
    `<span style="display:inline-block;width:8px;height:8px;border-radius:50%;background:#38bdf8"></span>` +
    `<span>预览中：<b>${safeLabel}</b></span>` +
    roleControl +
    `<a href="/__preview/exit" style="margin-left:4px;color:#93c5fd;text-decoration:none;border-left:1px solid #334155;padding-left:8px">退出预览</a>` +
    `</div>`
  )
}

function decompressHtml(buf: Buffer, encoding: string): Buffer | null {
  const enc = encoding.toLowerCase().trim()
  if (!enc || enc === 'identity') return buf
  try {
    if (enc === 'gzip') return gunzipSync(buf)
    if (enc === 'deflate') return inflateSync(buf)
    if (enc === 'br') return brotliDecompressSync(buf)
  } catch {
    return null
  }
  return null
}

export function createPreviewGateway(cfg: PreviewGatewayConfig) {
  const runtime = new PreviewRuntimeManager({
    runnerUrl: cfg.runnerUrl,
    serviceToken: cfg.serviceToken,
    idleTimeoutMs: cfg.idleTimeoutMs,
    invalidateCache: invalidateTargetCache,
    validate: async target => {
      const response = await fetch(`${cfg.projectUrl}/internal/v1/project/preview/validate`, {
        method: 'POST', redirect: 'error',
        headers: { authorization: 'Bearer ' + cfg.serviceToken, 'content-type': 'application/json' },
        body: JSON.stringify({ target }), signal: AbortSignal.timeout(10_000)
      })
      if (response.status !== 200) {
        await response.body?.cancel()
        throw new Error('preview validation unavailable')
      }
      const result = await response.json() as { target_id?: string; valid?: boolean }
      if (result?.target_id !== target || typeof result.valid !== 'boolean')
        throw new Error('invalid preview validation response')
      return result.valid
    }
  })
  runtime.startReaper()

  const serviceTokenBuf = Buffer.from(cfg.serviceToken)
  const authCache = new Map<string, { exp: number; value: AuthResult }>()

  function isService(req: IncomingMessage) {
    const raw = (req.headers.authorization ?? '').replace(/^Bearer\s+/i, '')
    const buf = Buffer.from(raw)
    return buf.length === serviceTokenBuf.length && timingSafeEqual(buf, serviceTokenBuf)
  }

  function invalidateTargetCache(targetId: string) {
    for (const key of authCache.keys()) {
      if (key.endsWith('::' + targetId)) authCache.delete(key)
    }
  }

  function resolveBoardCookie(cookies: Record<string, string>, target: string): string | undefined {
    if (cookies[BOARD_COOKIE]) return cookies[BOARD_COOKIE]
    if (cfg.mode === 'subdomain' && cookies[SUBDOMAIN_AUTH_COOKIE]) {
      const claim = verifyToken<{ board: string; target: string; exp: number }>(
        cfg.serviceToken,
        cookies[SUBDOMAIN_AUTH_COOKIE]
      )
      if (claim && (claim.target === target || target === 'default')) {
        return claim.board
      }
    }
    return undefined
  }

  async function authorize(boardCookie: string | undefined, target: string): Promise<{ status: number; auth?: AuthResult; message?: string }> {
    if (!boardCookie) return { status: 401, message: 'login required' }
    const cacheKey = `${boardCookie}::${target}`
    const cached = authCache.get(cacheKey)
    if (cached && cached.exp > Date.now()) {
      return { status: 200, auth: cached.value }
    }
    const r = await fetch(`${cfg.projectUrl}/internal/v1/project/preview/authorize`, {
      method: 'POST',
      headers: {
        authorization: 'Bearer ' + cfg.serviceToken,
        'content-type': 'application/json'
      },
      body: JSON.stringify({ cookie: boardCookie, target }),
      signal: AbortSignal.timeout(10_000)
    })
    if (!r.ok) {
      const err = (await r.json().catch(() => ({}))) as { message?: string }
      return { status: r.status, message: err.message || 'preview authorization denied' }
    }
    const data = (await r.json()) as AuthResult
    if (cfg.authCacheTtlMs > 0) {
      authCache.set(cacheKey, { exp: Date.now() + cfg.authCacheTtlMs, value: data })
    }
    return { status: 200, auth: data }
  }

  function resolveTarget(req: IncomingMessage, cookies: Record<string, string>) {
    if (cfg.mode === 'subdomain') {
      const host = (req.headers.host ?? '').split(':')[0].toLowerCase()
      const first = host.split('.')[0]
      if (first && (first.startsWith('pr-') || first.startsWith('session-'))) return first
      return 'default'
    }
    return cookies[PREVIEW_COOKIE] || 'default'
  }

  async function proxyRequest(
    req: IncomingMessage,
    res: ServerResponse,
    targetUrl: string,
    extraHeaders: Record<string, string>,
    bannerLabel?: string
  ) {
    const body = ['GET', 'HEAD'].includes((req.method ?? 'GET').toUpperCase()) ? undefined : await readBody(req)
    const parsed = new URL(targetUrl)
    const headers: Record<string, string> = {}
    for (const [k, v] of Object.entries(req.headers)) {
      if (v === undefined) continue
      const lk = k.toLowerCase()
      if (['connection', 'keep-alive', 'transfer-encoding', 'content-length'].includes(lk)) continue
      if (lk === 'cookie') {
        const cleaned = stripGatewayCookies(Array.isArray(v) ? v.join('; ') : v)
        if (cleaned) headers['cookie'] = cleaned
        continue
      }
      headers[lk] = Array.isArray(v) ? v.join(', ') : v
    }
    if (req.headers.host) {
      headers['host'] = req.headers.host
      headers['x-forwarded-host'] = req.headers.host
    }
    if (body && body.length > 0) headers['content-length'] = String(body.length)
    Object.assign(headers, extraHeaders)

    const transport = parsed.protocol === 'https:' ? https : http
    await new Promise<void>((resolve, reject) => {
      let settled = false
      let upstreamRes: http.IncomingMessage | undefined
      const cleanup = () => {
        res.off('close', onClientClose)
      }
      const finish = () => {
        if (settled) return
        settled = true
        cleanup()
        resolve()
      }
      const fail = (err: unknown) => {
        if (settled) return
        settled = true
        cleanup()
        reject(err)
      }
      const onClientClose = () => {
        if (res.writableEnded) return
        upstreamRes?.destroy()
        ureq.destroy()
        finish()
      }

      const ureq = transport.request(
        {
          protocol: parsed.protocol,
          hostname: parsed.hostname,
          port: parsed.port || (parsed.protocol === 'https:' ? 443 : 80),
          path: parsed.pathname + parsed.search,
          method: req.method ?? 'GET',
          headers
        },
        (ures) => {
          upstreamRes = ures
          if (settled || res.destroyed) {
            ures.destroy()
            return finish()
          }
          const ct = String(ures.headers['content-type'] ?? '').toLowerCase()
          const enc = String(ures.headers['content-encoding'] ?? '').toLowerCase()
          const shouldInjectHtml =
            cfg.injectBanner &&
            Boolean(bannerLabel) &&
            ct.includes('text/html') &&
            (!enc || ['identity', 'gzip', 'deflate', 'br'].includes(enc))

          if (!shouldInjectHtml) {
            // Stream non-HTML, SSE, and precompressed responses directly without buffering or stripping Content-Encoding.
            const outHeaders: Record<string, string | string[]> = {}
            for (const [k, v] of Object.entries(ures.headers)) {
              if (v === undefined) continue
              const lk = k.toLowerCase()
              if (['connection', 'keep-alive'].includes(lk)) continue
              outHeaders[lk] = v
            }
            if (cfg.mode === 'cookie-switch') {
              // Prevent cross-version browser cache reuse when switching preview_target on the same origin.
              outHeaders['cache-control'] = 'private, no-cache'
              const prevVary = String(outHeaders['vary'] ?? '')
              outHeaders['vary'] = prevVary ? (prevVary.toLowerCase().includes('cookie') ? prevVary : `${prevVary}, Cookie`) : 'Cookie'
            }
            res.writeHead(ures.statusCode ?? 502, outHeaders)
            ures.pipe(res)
            ures.on('end', finish)
            ures.on('close', finish)
            ures.on('error', fail)
            return
          }

          const chunks: Buffer[] = []
          ures.on('data', (c: Buffer) => chunks.push(c))
          ures.on('end', () => {
            if (settled || res.destroyed) return finish()
            const raw = Buffer.concat(chunks)
            const outHeaders: Record<string, string | string[]> = {}
            for (const [k, v] of Object.entries(ures.headers)) {
              if (v === undefined) continue
              const lk = k.toLowerCase()
              if (['transfer-encoding', 'connection', 'content-length'].includes(lk)) continue
              outHeaders[lk] = v
            }
            const decoded = decompressHtml(raw, enc)
            if (!decoded) {
              // If decompression failed, forward original bytes and encoding intact.
              outHeaders['content-length'] = String(raw.length)
              res.writeHead(ures.statusCode ?? 502, outHeaders)
              res.end(raw)
              return finish()
            }
            delete outHeaders['content-encoding']
            const html = decoded.toString('utf8')
            const banner = renderBanner(bannerLabel!, Boolean(cfg.authHookUrl))
            const patched = /<\/body>/i.test(html) ? html.replace(/<\/body>/i, banner + '</body>') : html + banner
            const payload = Buffer.from(patched, 'utf8')
            outHeaders['content-length'] = String(payload.length)
            if (cfg.mode === 'cookie-switch') {
              outHeaders['cache-control'] = 'private, no-cache'
              const prevVary = String(outHeaders['vary'] ?? '')
              outHeaders['vary'] = prevVary ? (prevVary.toLowerCase().includes('cookie') ? prevVary : `${prevVary}, Cookie`) : 'Cookie'
            }
            res.writeHead(ures.statusCode ?? 502, outHeaders)
            res.end(payload)
            finish()
          })
          ures.on('error', fail)
        }
      )
      res.on('close', onClientClose)
      ureq.on('error', (err) => {
        if (settled) return
        fail(err)
      })
      if (body && body.length > 0) ureq.write(body)
      ureq.end()
    })
  }

  const server = http.createServer(async (req, res) => {
    try {
      const url = new URL(req.url ?? '/', 'http://preview.local')
      const method = (req.method ?? 'GET').toUpperCase()

      // --- Internal control plane (called by Cloister Project outbox) ---
      if (url.pathname === '/internal/v1/health' && method === 'GET') {
        return writeJson(res, 200, { status: 'ok', mode: cfg.mode })
      }
      if (url.pathname === '/internal/v1/previews/open' && method === 'POST') {
        if (!isService(req)) return writeJson(res, 401, { error: 'unauthorized' })
        const spec = JSON.parse((await readBody(req)).toString('utf8')) as PreviewTargetSpec
        if (typeof spec?.target_id !== 'string' || !spec.target_id) return writeJson(res, 400, { error: 'target_id required' })
        const entry = await runtime.open(spec)
        return writeJson(res, 200, { target_id: entry.spec.target_id, state: entry.state })
      }
      if (url.pathname === '/internal/v1/previews/revoke' && method === 'POST') {
        if (!isService(req)) return writeJson(res, 401, { error: 'unauthorized' })
        const body = JSON.parse((await readBody(req)).toString('utf8')) as { target_id: string; repo?: string; pr?: number; sha?: string }
        if (typeof body?.target_id !== 'string' || !body.target_id) return writeJson(res, 400, { error: 'target_id required' })
        await runtime.revoke(body)
        return writeJson(res, 200, { target_id: body.target_id, state: 'revoked' })
      }

      const cookies = parseCookies(req.headers.cookie)

      // --- Subdomain mode authentication handoff on the main origin ---
      if (url.pathname === '/__preview/handoff' && method === 'GET') {
        const target = url.searchParams.get('target')?.trim() || ''
        const next = safeNext(url.searchParams.get('next'), '/')
        if (!target) return writeJson(res, 400, { error: 'target required' })
        const boardCookie = cookies[BOARD_COOKIE]
        const check = await authorize(boardCookie, target)
        if (check.status === 401) {
          res.writeHead(302, { location: cfg.loginUrl })
          return res.end()
        }
        if (check.status !== 200 || !check.auth || !boardCookie) {
          return writeJson(res, check.status, { error: 'preview_denied', message: check.message })
        }
        const ticket = signToken(cfg.serviceToken, {
          board: boardCookie,
          target,
          exp: Date.now() + 60_000
        })
        const host = req.headers.host ?? 'localhost'
        const proto = cfg.secureCookie ? 'https' : 'http'
        const dest = new URL(`/__preview/enter`, `${proto}://${target}.${host}`)
        dest.searchParams.set('target', target)
        dest.searchParams.set('ticket', ticket)
        dest.searchParams.set('next', next)
        res.writeHead(302, { location: dest.href, 'cache-control': 'no-store' })
        return res.end()
      }

      // --- Public preview entry / exit / role switch ---
      if (url.pathname === '/__preview/enter' && method === 'GET') {
        const target = url.searchParams.get('target')?.trim() || ''
        const next = safeNext(url.searchParams.get('next'), '/')
        if (!target) return writeJson(res, 400, { error: 'target required' })

        let boardCookie = resolveBoardCookie(cookies, target)
        const ticketParam = url.searchParams.get('ticket')?.trim()
        if (!boardCookie && cfg.mode === 'subdomain' && ticketParam) {
          const claim = verifyToken<{ board: string; target: string; exp: number }>(cfg.serviceToken, ticketParam)
          if (claim && claim.target === target) boardCookie = claim.board
        }

        const check = await authorize(boardCookie, target)
        if (check.status === 401) {
          res.writeHead(302, { location: cfg.loginUrl })
          return res.end()
        }
        if (check.status !== 200 || !check.auth || !boardCookie) {
          return writeJson(res, check.status, { error: 'preview_denied', message: check.message })
        }
        const setCookies = [...clearCookieLines(cfg.clearCookies, cfg.secureCookie)]
        if (cfg.mode === 'subdomain') {
          const scopedCookie = signToken(cfg.serviceToken, {
            board: boardCookie,
            target,
            exp: Date.now() + 12 * 3600 * 1000
          })
          setCookies.push(`${SUBDOMAIN_AUTH_COOKIE}=${encodeURIComponent(scopedCookie)}; Path=/; HttpOnly; SameSite=Lax${cookieAttr(cfg.secureCookie)}`)
        } else {
          setCookies.push(`${PREVIEW_COOKIE}=${encodeURIComponent(target)}; Path=/; HttpOnly; SameSite=Lax${cookieAttr(cfg.secureCookie)}`)
        }
        res.writeHead(302, { 'set-cookie': setCookies, location: next, 'cache-control': 'no-store' })
        return res.end()
      }

      if (url.pathname === '/__preview/exit' && method === 'GET') {
        const next = safeNext(url.searchParams.get('next'), '/')
        let location = next
        if (cfg.mode === 'subdomain') {
          const host = req.headers.host ?? ''
          const currentTarget = resolveTarget(req, cookies)
          if (currentTarget !== 'default' && host.toLowerCase().startsWith(currentTarget + '.')) {
            const mainHost = host.slice(currentTarget.length + 1)
            const proto = cfg.secureCookie ? 'https' : 'http'
            location = `${proto}://${mainHost}${next}`
          }
        }
        const setCookies = [
          `${PREVIEW_COOKIE}=; Path=/; Max-Age=0; HttpOnly; SameSite=Lax${cookieAttr(cfg.secureCookie)}`,
          `${SUBDOMAIN_AUTH_COOKIE}=; Path=/; Max-Age=0; HttpOnly; SameSite=Lax${cookieAttr(cfg.secureCookie)}`,
          ...clearCookieLines(cfg.clearCookies, cfg.secureCookie)
        ]
        res.writeHead(302, { 'set-cookie': setCookies, location, 'cache-control': 'no-store' })
        return res.end()
      }

      if (url.pathname === '/__preview/roles' && method === 'GET') {
        if (!cfg.authHookUrl) return writeJson(res, 404, { error: 'auth_hook_not_configured' })
        const target = resolveTarget(req, cookies)
        const check = await authorize(resolveBoardCookie(cookies, target), 'default')
        if (check.status !== 200) return writeJson(res, check.status, { error: 'unauthorized' })
        const r = await fetch(`${cfg.authHookUrl}/roles`, {
          headers: { authorization: 'Bearer ' + cfg.serviceToken },
          signal: AbortSignal.timeout(5000)
        })
        const data = await r.json().catch(() => ({ roles: [] }))
        return writeJson(res, r.status, data)
      }

      if (url.pathname === '/__preview/switch-role' && method === 'POST') {
        if (!cfg.authHookUrl) return writeJson(res, 404, { error: 'auth_hook_not_configured' })
        const target = resolveTarget(req, cookies)
        const check = await authorize(resolveBoardCookie(cookies, target), target)
        if (check.status !== 200 || !check.auth) return writeJson(res, check.status, { error: 'unauthorized' })
        const body = JSON.parse((await readBody(req)).toString('utf8')) as { role?: string }
        if (!body?.role) return writeJson(res, 400, { error: 'role required' })
        const r = await fetch(`${cfg.authHookUrl}/switch`, {
          method: 'POST',
          headers: {
            authorization: 'Bearer ' + cfg.serviceToken,
            'content-type': 'application/json'
          },
          body: JSON.stringify({ role: body.role, target, member: check.auth.member }),
          signal: AbortSignal.timeout(10_000)
        })
        if (!r.ok) return writeJson(res, r.status, { error: 'role_switch_failed' })
        const data = (await r.json()) as { set_cookies?: string[]; role?: string }
        const replacementCookies = data.set_cookies ?? []
        const replacedNames = new Set(replacementCookies.map(cookieNameFromSetCookie).filter(Boolean))
        // Clear stale app cookies first (excluding any cookie being freshly set by the auth hook).
        const outCookies = [
          ...clearCookieLines(cfg.clearCookies, cfg.secureCookie, replacedNames),
          ...replacementCookies
        ]
        const raw = JSON.stringify({ ok: true, role: data.role ?? body.role })
        res.writeHead(200, {
          'content-type': 'application/json; charset=utf-8',
          'content-length': String(Buffer.byteLength(raw)),
          ...(outCookies.length > 0 ? { 'set-cookie': outCookies } : {})
        })
        return res.end(raw)
      }

      // --- Application traffic routing ---
      const target = resolveTarget(req, cookies)
      if (target === 'default') {
        if (!cfg.defaultUpstream) return writeJson(res, 404, { error: 'no_default_upstream' })
        return await proxyRequest(req, res, cfg.defaultUpstream + (req.url ?? '/'), {})
      }

      const check = await authorize(resolveBoardCookie(cookies, target), target)
      if (check.status === 401) {
        if ((req.headers.accept ?? '').includes('text/html')) {
          res.writeHead(302, { location: cfg.loginUrl })
          return res.end()
        }
        return writeJson(res, 401, { error: 'unauthorized', message: check.message })
      }
      if (check.status !== 200 || !check.auth) {
        if (cfg.mode === 'cookie-switch' && check.status === 404 && (req.headers.accept ?? '').includes('text/html')) {
          res.writeHead(404, {
            'content-type': 'text/html; charset=utf-8',
            'set-cookie': `${PREVIEW_COOKIE}=; Path=/; Max-Age=0; HttpOnly; SameSite=Lax${cookieAttr(cfg.secureCookie)}`
          })
          return res.end(`<!doctype html><meta charset="utf-8"><title>预览已关闭</title><p>该预览版本未开放或已关闭。</p><p><a href="/__preview/exit">返回默认环境</a></p>`)
        }
        return writeJson(res, check.status, { error: 'preview_denied', message: check.message })
      }

      const auth = check.auth
      if (auth.kind === 'session') {
        if (!auth.orchestrator_url || !auth.task_id) {
          return writeJson(res, 502, { error: 'missing_orchestrator_url' })
        }
        const upstreamUrl = `${auth.orchestrator_url.replace(/\/$/, '')}/internal/v1/tasks/${encodeURIComponent(auth.task_id)}/preview${req.url ?? '/'}`
        return await proxyRequest(
          req,
          res,
          upstreamUrl,
          { authorization: 'Bearer ' + cfg.serviceToken },
          auth.label
        )
      }

      if (auth.kind === 'pr') {
        const upstreamBase = await runtime.ensureStarted({
          target_id: auth.target_id,
          project_id: auth.project_id,
          issue_id: auth.issue_id,
          delivery_id: auth.delivery_id,
          repo: auth.repo ?? '',
          pr: auth.pr ?? 0,
          sha: auth.sha ?? ''
        })
        return await proxyRequest(req, res, upstreamBase + (req.url ?? '/'), {}, auth.label)
      }

      return writeJson(res, 404, { error: 'unknown_preview_kind' })
    } catch (err) {
      if (!res.headersSent) {
        writeJson(res, 502, { error: 'preview_gateway_error', message: err instanceof Error ? err.message : String(err) })
      }
    }
  })

  return {
    server,
    runtime,
    async close() {
      await runtime.stopReaper()
      await new Promise<void>((resolve) => server.close(() => resolve()))
    }
  }
}
