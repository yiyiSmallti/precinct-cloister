// A headless Chrome over the DevTools protocol for the board scenarios (sessions-board, knowledge), and the board's
// WeCom sign-in that gives a member their board cookie.
import { spawn, type ChildProcess } from 'node:child_process'
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, join } from 'node:path'
import { call, sleep, type CloudEnv } from './cloud-env.ts'

// ---------- Chrome over the DevTools protocol ----------
export function chromeBin() {
  const found = [process.env.CHROME_BIN, '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
    '/usr/bin/google-chrome', '/usr/bin/google-chrome-stable', '/usr/bin/chromium', '/usr/bin/chromium-browser'].find(p => p && existsSync(p))
  if (!found) { console.error('this scenario needs Chrome or Chromium: set CHROME_BIN'); process.exit(2) }
  return found
}
export async function startChrome(shots: string) {
  const folder = basename(shots)
  const launch = async () => {
    const dir = mkdtempSync(join(tmpdir(), 'sessions-board-chrome-'))
    const args = [
      '--headless=new', '--disable-gpu', '--disable-dev-shm-usage', '--no-first-run', '--no-default-browser-check',
      '--disable-extensions', '--remote-debugging-port=0', `--user-data-dir=${dir}`, '--lang=zh-CN', '--force-color-profile=srgb', '--hide-scrollbars',
      ...(process.env.CI || process.getuid?.() === 0 ? ['--no-sandbox'] : []),
      'about:blank'
    ]
    const proc: ChildProcess = spawn(chromeBin(), args, { stdio: 'ignore' })
    const portFile = join(dir, 'DevToolsActivePort')
    for (let i = 0; i < 300 && !existsSync(portFile) && proc.exitCode === null; i++) await sleep(100)
    if (!existsSync(portFile)) {
      try { proc.kill('SIGKILL') } catch {}
      try { rmSync(dir, { recursive: true, force: true }) } catch {}
      return null
    }
    return { dir, proc, portFile }
  }
  const started = (await launch()) ?? (await launch())
  if (!started) throw new Error('Chrome failed to write DevToolsActivePort after retry')
  const { dir, proc, portFile } = started
  const port = readFileSync(portFile, 'utf8').split('\n')[0]
  const targets = await (await fetch(`http://127.0.0.1:${port}/json/list`)).json() as { type: string; webSocketDebuggerUrl: string }[]
  const ws = new WebSocket(targets.find(t => t.type === 'page')!.webSocketDebuggerUrl)
  await new Promise((res, rej) => { ws.onopen = res; ws.onerror = rej })
  let id = 0
  const waiting = new Map<number, { res: (v: any) => void; rej: (e: Error) => void }>()
  ws.onmessage = (m) => {
    const msg = JSON.parse(String(m.data))
    const w = msg.id && waiting.get(msg.id)
    if (!w) return
    waiting.delete(msg.id)
    msg.error ? w.rej(new Error(msg.error.message)) : w.res(msg.result)
  }
  const send = (method: string, params: object = {}) => new Promise<any>((res, rej) => {
    const n = ++id
    waiting.set(n, { res, rej })
    ws.send(JSON.stringify({ id: n, method, params }))
  })
  await send('Page.enable')
  await send('Runtime.enable')
  const size = (height: number) => send('Emulation.setDeviceMetricsOverride', { width: 1440, height, deviceScaleFactor: 1, mobile: false })
  await size(900)
  const evaluate = async (expr: string) => {
    const r = await send('Runtime.evaluate', { expression: expr, returnByValue: true, awaitPromise: true })
    if (r.exceptionDetails) throw new Error(`${expr}: ${r.exceptionDetails.exception?.description ?? r.exceptionDetails.text}`)
    return r.result.value
  }
  return {
    send, evaluate, size,
    async signedInAs(origin: string, cookie: string) {
      await send('Network.clearBrowserCookies')
      const [name, value] = cookie.split('=')
      await send('Network.setCookie', { name, value, url: origin + '/', httpOnly: true, sameSite: 'Lax' })
    },
    /** A fresh load every time: a hash change alone would keep the page (and the member) of the last one. */
    async open(url: string) {
      await send('Page.navigate', { url: 'about:blank' })
      await this.until('document.readyState === "complete" && location.href === "about:blank"')
      await send('Page.navigate', { url })
      await this.until('document.readyState === "complete"')
    },
    /** Waits until expr is truthy in the page; returns its value. */
    async until(expr: string, ms = 10000) {
      const end = Date.now() + ms
      let last: unknown
      while (Date.now() < end) {
        try { last = await evaluate(expr); if (last) return last } catch (e) { last = String(e) }
        await sleep(100)
      }
      throw new Error(`timed out waiting for ${expr} (last: ${JSON.stringify(last)})`)
    },
    /** A screenshot of the whole board: the stage scrolls inside the window, so the window grows to fit it. */
    async shot(file: string) {
      const h = await evaluate(`Math.min(6000, Math.max(900, document.getElementById('stage').scrollHeight, document.getElementById('peek').hidden ? 0 : document.querySelector('#peek .scroll').scrollHeight + 120))`)
      await size(h)
      await sleep(400)
      const { data } = await send('Page.captureScreenshot', { format: 'png' })
      writeFileSync(join(shots, file), Buffer.from(data, 'base64'))
      await size(900)
      return `${folder}/${file}`
    },
    async close() {
      ws.close()
      proc.kill('SIGTERM')
      await new Promise(r => (proc.exitCode !== null ? r(null) : proc.once('exit', r)))
      rmSync(dir, { recursive: true, force: true })
    }
  }
}

/** Signs a member in to the board through the fake WeCom; returns the board's session cookie (name=value). */
export async function boardSignIn(env: CloudEnv, userid: string) {
  const board = env.project!
  env.wecom.setLogin(userid)
  const begin = await call('GET', `${board}/v1/project/web/login?return=${encodeURIComponent('/board/')}`)
  const nonce = (begin.headers.get('set-cookie') ?? '').split(';')[0]
  const startAt = await call('GET', begin.headers.get('location')!)
  const wecom = await call('GET', startAt.headers.get('location')!)
  const callback = await call('GET', wecom.headers.get('location')!)
  const session = await fetch(callback.headers.get('location')!, { redirect: 'manual', headers: { cookie: nonce } })
  const cookie = (session.headers.getSetCookie().find(c => c.startsWith('cloister_board=')) ?? '').split(';')[0]
  if (!cookie) throw new Error(`${userid} did not get a board session`)
  return cookie
}
